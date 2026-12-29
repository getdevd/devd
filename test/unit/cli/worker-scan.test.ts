import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  SessionStatus,
} from "../../../src/sessions/runner.ts";
import { SCAN_SESSION_DEADLINE_MS } from "../../../src/sessions/scan-deadline.ts";
import { type RigRow, scanRig } from "../../helpers/scan-rig.ts";

const fail = (kind: "status-failed" | "idle-failed" | "pane-failed", gone?: true): SessionError =>
  kind === "pane-failed"
    ? { kind, detail: "boom", ...(gone === true ? { gone } : {}) }
    : { kind, detail: "boom" };

const ALL = ["status", "activity", "idle", "pane"];
/** Each stop point with the reads it allows, failing sessions between succeeding ones. */
const STOPS: { row: RigRow; reads: string[] }[] = [
  { row: { card: "V-01", machine: "vm" }, reads: ALL },
  { row: { card: "V-02", machine: "vm", status: err(fail("status-failed")) }, reads: ["status"] },
  { row: { card: "V-03", machine: "vm" }, reads: ALL },
  { row: { card: "V-04", machine: "vm", status: ok("stopped") }, reads: ["status"] },
  { row: { card: "V-05", machine: "vm", status: ok("no-pane") }, reads: ["status"] },
  {
    row: { card: "V-06", machine: "vm", activity: err(fail("idle-failed")) },
    reads: ["status", "activity"],
  },
  { row: { card: "V-07", machine: "vm" }, reads: ALL },
  {
    row: { card: "V-08", machine: "vm", idle: err(fail("idle-failed")) },
    reads: ["status", "activity", "idle"],
  },
  { row: { card: "V-09", machine: "vm", pane: err(fail("pane-failed")) }, reads: ALL },
  { row: { card: "V-10", machine: "vm", pane: err(fail("pane-failed", true)) }, reads: ALL },
  { row: { card: "V-11", machine: "vm", idle: ok(11), pane: ok("last") }, reads: ALL },
];

const Reply = z.strictObject({
  result: z.literal("ok"),
  sessions: z.array(z.record(z.string(), z.unknown())),
});

describe("devd worker scan: reads", () => {
  test("each session's reads run in order and stop at its own stop point", async () => {
    const rig = scanRig(STOPS.map((s) => s.row));
    const ids = STOPS.map((s) => rig.id(s.row.card));
    const r = await rig.worker("scan", { session_ids: ids, lines: 40 });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    // The sessions are read side by side, so only each session's own order is fixed.
    const readsOf = (id: string | undefined) =>
      rig.vmRunner.reads.filter((x) => x.sessionId === id).map((x) => x.verb);
    expect(ids.map(readsOf)).toEqual(STOPS.map((s) => s.reads));
    const panes = rig.vmRunner.reads.filter((x) => x.verb === "pane");
    expect(panes.length).toBeGreaterThan(0);
    expect(panes.every((x) => x.lines === 40)).toBe(true);
    const reply = Reply.parse(JSON.parse(r.out));
    expect(reply.sessions.map((s) => Object.keys(s))).toEqual(
      STOPS.map((s) => ["session_id", ...s.reads]),
    );
    expect(reply.sessions.map((s) => s.session_id)).toEqual(ids);
    expect(reply.sessions.at(-1)).toEqual({
      session_id: ids.at(-1),
      status: {
        result: "running",
        session_id: ids.at(-1),
        name: "eng:V-11",
        handle: ids.at(-1),
        cwd: "/w",
      },
      activity: { result: "ok", session_id: ids.at(-1), quiet_s: 0, tool_running: false },
      idle: { result: "ok", session_id: ids.at(-1), idle_s: 11 },
      pane: { result: "ok", text: "last" },
    });
    expect(reply.sessions[9]?.pane).toEqual({ result: "no-pane", session_id: ids[9] });
  });

  test("the pane line count is the request's", async () => {
    const rig = scanRig([{ card: "V-1", machine: "vm" }]);
    const r = await rig.worker("scan", { session_ids: [rig.id("V-1")], lines: 7 });
    expect(r.code).toBe(0);
    expect(rig.vmRunner.paneCalls).toEqual([{ sessionId: rig.id("V-1"), lines: 7 }]);
  });
});

describe("devd worker scan: refusals and unknown ids", () => {
  const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  test.each<[string, unknown]>([
    ["not JSON", "{"],
    ["no lines", { session_ids: [ID] }],
    ["no ids", { lines: 40 }],
    ["an empty id list", { session_ids: [], lines: 40 }],
    ["an id that is no UUID", { session_ids: ["eng:A-1"], lines: 40 }],
    ["zero lines", { session_ids: [ID], lines: 0 }],
    ["too many lines", { session_ids: [ID], lines: 201 }],
    ["an extra key", { session_ids: [ID], lines: 40, styled: true }],
  ])("%s is refused as the other verbs refuse a bad request", async (_what, request) => {
    const rig = scanRig([]);
    const r = await rig.worker("scan", request);
    expect(r.code).toBe(2);
    expect(r.err).toBe("");
    const reply = z
      .strictObject({ result: z.literal("failed"), reason: z.string().min(1) })
      .parse(JSON.parse(r.out));
    expect(r.out).toBe(`${JSON.stringify(reply)}\n`);
    expect(rig.vmRunner.reads).toEqual([]);
  });

  test("a request that is not JSON gets the status verb's exact reply", async () => {
    const rig = scanRig([]);
    expect(await rig.worker("scan", "{")).toEqual(await rig.worker("status", "{"));
  });

  test("an unknown id gets the status verb's reply and no other read", async () => {
    const rig = scanRig([{ card: "V-1", machine: "vm" }]);
    const known = rig.id("V-1");
    const r = await rig.worker("scan", { session_ids: [ID, known], lines: 40 });
    expect(r.code).toBe(0);
    const status = await rig.worker("status", { session_id: ID });
    const reply = Reply.parse(JSON.parse(r.out));
    expect(reply.sessions[0]).toEqual({ session_id: ID, status: JSON.parse(status.out) });
    expect(JSON.parse(status.out)).toEqual({ result: "unknown", session_id: ID });
    // The unknown id stopped only its own reads.
    expect(Object.keys(reply.sessions[1] ?? {})).toEqual(["session_id", ...ALL]);
  });
});

describe("devd worker scan: many sessions and a hung one", () => {
  test("201 ids are accepted, and each gets its own reply", async () => {
    const rig = scanRig([]);
    const ids = Array.from(
      { length: 201 },
      (_, i) => `bbbbbbbb-bbbb-4bbb-8bbb-${String(i).padStart(12, "0")}`,
    );
    const r = await rig.worker("scan", { session_ids: ids, lines: 40 });
    expect(r.code).toBe(0);
    const reply = Reply.parse(JSON.parse(r.out));
    expect(reply.sessions.map((x) => x.session_id)).toEqual(ids);
  });

  test("a session whose reads hang fails alone at its deadline; the others return their reads", async () => {
    const rig = scanRig([
      { card: "V-1", machine: "vm", idle: ok(1), pane: ok("one") },
      { card: "V-2", machine: "vm" },
      { card: "V-3", machine: "vm", idle: ok(3), pane: ok("three") },
    ]);
    const hung = rig.id("V-2");
    const vm = rig.vmRunner;
    const status = vm.status.bind(vm);
    // The hung session's status read never answers.
    vm.status = (s: SessionRef): Promise<Result<SessionStatus, SessionError>> =>
      s.sessionId === hung ? new Promise(() => {}) : status(s);
    const clock = new FakeClock(1_800_000_000_000);
    const ids = ["V-1", "V-2", "V-3"].map((c) => rig.id(c));
    let settled = false;
    const call = rig.worker("scan", { session_ids: ids, lines: 40 }, clock).finally(() => {
      settled = true;
    });
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    const panes = () => vm.reads.filter((x) => x.verb === "pane").length;
    for (let i = 0; i < 2_000 && panes() < 2; i++) await turn();
    expect(panes()).toBe(2);
    // The healthy sessions are done; the call waits only on the hung one, until its deadline.
    clock.advance(SCAN_SESSION_DEADLINE_MS - 1);
    for (let i = 0; i < 20; i++) await turn();
    expect(settled).toBe(false);
    clock.advance(1);
    const r = await call;
    expect(r.code).toBe(0);
    const reply = Reply.parse(JSON.parse(r.out));
    expect(reply.sessions[0]?.pane).toEqual({ result: "ok", text: "one" });
    expect(reply.sessions[2]?.pane).toEqual({ result: "ok", text: "three" });
    expect(reply.sessions[1]).toEqual({
      session_id: hung,
      status: {
        result: "failed",
        reason: "the reads of the session did not end within 20 s",
      },
    });
  });
});

describe("devd worker scan: each read gets what is left of the session's deadline", () => {
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

  test("a status read that hangs is ended at the session deadline, and the call returns by then", async () => {
    const rig = scanRig([{ card: "V-1", machine: "vm" }]);
    const vm = rig.vmRunner;
    const clock = new FakeClock(1_800_000_000_000);
    const timeouts: (number | undefined)[] = [];
    let ended = false;
    // Like a child read that hangs: it answers only when its timeout ends it.
    vm.status = (
      _s: SessionRef,
      opts?: { readonly timeoutMs?: number },
    ): Promise<Result<SessionStatus, SessionError>> => {
      timeouts.push(opts?.timeoutMs);
      return new Promise((resolve) => {
        if (opts?.timeoutMs === undefined) return;
        clock.timer(opts.timeoutMs, () => {
          ended = true;
          resolve(err({ kind: "status-failed", detail: "timed out" }));
        });
      });
    };
    let settled = false;
    const call = rig
      .worker("scan", { session_ids: [rig.id("V-1")], lines: 40 }, clock)
      .finally(() => {
        settled = true;
      });
    for (let i = 0; i < 2_000 && timeouts.length === 0; i++) await turn();
    expect(timeouts).toEqual([SCAN_SESSION_DEADLINE_MS]);
    clock.advance(SCAN_SESSION_DEADLINE_MS - 1);
    for (let i = 0; i < 20; i++) await turn();
    expect(settled).toBe(false);
    expect(ended).toBe(false);
    clock.advance(1);
    const r = await call;
    expect(ended).toBe(true);
    expect(r.code).toBe(0);
    const reply = Reply.parse(JSON.parse(r.out));
    expect(reply.sessions[0]).toMatchObject({ status: { result: "failed" } });
    expect(reply.sessions[0]?.activity).toBeUndefined();
  });

  test("each later read gets the deadline less the time the earlier reads took", async () => {
    const rig = scanRig([{ card: "V-1", machine: "vm", idle: ok(1), pane: ok("one") }]);
    const vm = rig.vmRunner;
    const clock = new FakeClock(1_800_000_000_000);
    const timeouts: Record<string, number | undefined> = {};
    const status = vm.status.bind(vm);
    // The status read takes 5 s and activity 3 s; idle and pane answer at once.
    vm.status = (s: SessionRef, opts?: { readonly timeoutMs?: number }) => {
      timeouts.status = opts?.timeoutMs;
      return new Promise<Result<SessionStatus, SessionError>>((resolve) => {
        clock.timer(5_000, () => resolve(status(s)));
      });
    };
    const activity = vm.activity.bind(vm);
    vm.activity = (s: SessionRef, opts?: { readonly timeoutMs?: number }) => {
      timeouts.activity = opts?.timeoutMs;
      return new Promise<Result<PaneReading, SessionError>>((resolve) => {
        clock.timer(3_000, () => resolve(activity(s)));
      });
    };
    const idle = vm.idle.bind(vm);
    vm.idle = (s: SessionRef, opts?: { readonly timeoutMs?: number }) => {
      timeouts.idle = opts?.timeoutMs;
      return idle(s);
    };
    const pane = vm.pane.bind(vm);
    vm.pane = (
      s: SessionRef,
      lines: number,
      opts?: { readonly styled?: boolean; readonly timeoutMs?: number },
    ) => {
      timeouts.pane = opts?.timeoutMs;
      return pane(s, lines, opts);
    };
    const call = rig.worker("scan", { session_ids: [rig.id("V-1")], lines: 40 }, clock);
    for (let i = 0; i < 2_000 && timeouts.status === undefined; i++) await turn();
    clock.advance(5_000);
    for (let i = 0; i < 2_000 && timeouts.activity === undefined; i++) await turn();
    clock.advance(3_000);
    const r = await call;
    expect(r.code).toBe(0);
    expect(timeouts).toEqual({
      status: SCAN_SESSION_DEADLINE_MS,
      activity: SCAN_SESSION_DEADLINE_MS - 5_000,
      idle: SCAN_SESSION_DEADLINE_MS - 8_000,
      pane: SCAN_SESSION_DEADLINE_MS - 8_000,
    });
    const reply = Reply.parse(JSON.parse(r.out));
    expect(reply.sessions[0]?.pane).toEqual({ result: "ok", text: "one" });
  });
});
