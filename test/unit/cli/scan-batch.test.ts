import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import {
  describeSessionError,
  type SessionError,
  type SessionStatus,
} from "../../../src/sessions/runner.ts";
import { SCAN_LATE_REASON, SCAN_SESSION_DEADLINE_MS } from "../../../src/sessions/scan-deadline.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { type RigRow, scanRig } from "../../helpers/scan-rig.ts";

const Rows = z.object({ rows: z.array(z.record(z.string(), z.unknown())) });
const rowsOf = (out: string) => Rows.parse(JSON.parse(out)).rows;
const ScanStdin = z.strictObject({ session_ids: z.array(z.string()), lines: z.number() });
const ScanRead = z.strictObject({
  kind: z.literal("scan_read"),
  at: z.number(),
  machine: z.string(),
  sessions: z.array(z.string()),
  statuses: z.array(z.string()),
  duration_ms: z.number(),
});
const scanReadsOf = (lines: readonly Record<string, unknown>[]) =>
  lines.filter((l) => l.kind === "scan_read").map((l) => ScanRead.parse(l));

const failure = (
  kind: "status-failed" | "idle-failed" | "pane-failed",
  detail: string,
  gone?: true,
): SessionError =>
  kind === "pane-failed" ? { kind, detail, ...(gone === true ? { gone } : {}) } : { kind, detail };

/** Several sessions on the worker with their own facts and failures, one on HQ, and a gone row. */
const MIXED: RigRow[] = [
  { card: "A-1", machine: "hq", activity: ok({ quiet_s: 9, tool_running: true }), idle: ok(90) },
  { card: "V-1", machine: "vm", activity: ok({ quiet_s: 11, tool_running: true }), idle: ok(101) },
  { card: "V-2", machine: "vm", activity: err(failure("idle-failed", "act-2")) },
  { card: "V-3", machine: "vm", activity: ok({ quiet_s: 13, tool_running: false }), idle: ok(103) },
  { card: "V-4", machine: "vm", idle: ok(104), pane: err(failure("pane-failed", "pane-4", true)) },
  { card: "V-5", machine: "vm", idle: ok(105), pane: err(failure("pane-failed", "pane-5")) },
  { card: "V-6", machine: "vm", status: ok("stopped") },
  { card: "V-7", machine: "vm", activity: ok({ quiet_s: 17, tool_running: null }), idle: ok(107) },
  { card: "V-8", machine: "vm", gone: true },
];
const LIVE_VM = ["V-1", "V-2", "V-3", "V-4", "V-5", "V-6", "V-7"];

const row = (card: string, machine: string, over: Record<string, unknown>) => ({
  address: `${machine}/eng:${card}`,
  card_id: card,
  machine,
  state: "running",
  exit_reason: null,
  idle_s: null,
  quiet_s: null,
  tool_running: null,
  blocked_reason: null,
  unread_count: 0,
  unread_age_s: null,
  attention: "ok",
  error: null,
  ...over,
});
/** A read's error as a remote row shows it: the worker's text, wrapped by HQ's remote runner. */
const remote = (e: SessionError) =>
  describeSessionError({ ...e, detail: `machine vm: ${describeSessionError(e)}` });

const READS = ["status", "activity", "idle", "pane"];

describe("devd scan: one call per machine", () => {
  test("one scan call per machine, no per-read call from the scan, one transport call", async () => {
    const rig = scanRig(MIXED);
    const outside: string[] = [];
    let inside = false;
    const hq = rig.hqRunner;
    const scan = hq.scan.bind(hq);
    hq.scan = async (sessions, lines) => {
      inside = true;
      try {
        return await scan(sessions, lines);
      } finally {
        inside = false;
      }
    };
    for (const verb of READS) {
      const read = Reflect.get(hq, verb).bind(hq);
      Reflect.set(hq, verb, (...a: unknown[]) => {
        if (!inside) outside.push(verb);
        return read(...a);
      });
    }
    const r = await rig.scan();
    expect(r.code).toBe(0);
    expect(hq.scanCalls).toEqual([{ sessionIds: [rig.id("A-1")], lines: 40 }]);
    expect(outside).toEqual([]);
    // Each remote read would be its own transport call, so one `scan` call is the only call.
    expect(rig.calls.map((c) => [c.machine, c.argv.join(" ")])).toEqual([
      ["vm", "devd worker scan"],
    ]);
    // The worker made the reads itself, and none of them for the gone row.
    expect(rig.vmRunner.scanCalls).toEqual([]);
    expect(new Set(rig.vmRunner.reads.map((x) => x.sessionId))).toEqual(
      new Set(LIVE_VM.map((c) => rig.id(c))),
    );
  });
});

describe("devd scan: end to end through the worker", () => {
  test("one request with every live id and 40 lines, and each row has its own facts", async () => {
    const rig = scanRig(MIXED);
    const r = await rig.scan();
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(rig.calls).toHaveLength(1);
    expect(ScanStdin.parse(JSON.parse(rig.calls[0]?.stdin ?? ""))).toEqual({
      session_ids: LIVE_VM.map((c) => rig.id(c)),
      lines: 40,
    });
    const quiet = { attention: "ok" };
    expect(rowsOf(r.out)).toEqual([
      row("A-1", "hq", { idle_s: 90, quiet_s: 9, tool_running: true, ...quiet }),
      row("V-1", "vm", { idle_s: 101, quiet_s: 11, tool_running: true, ...quiet }),
      row("V-2", "vm", {
        attention: "unreachable",
        error: remote(failure("idle-failed", "act-2")),
      }),
      row("V-3", "vm", { idle_s: 103, quiet_s: 13, tool_running: false, ...quiet }),
      // The worker's no-pane answer comes back as the pane's `gone` detail.
      row("V-4", "vm", { idle_s: 104, quiet_s: 0, tool_running: false, attention: "gone" }),
      row("V-5", "vm", {
        idle_s: 105,
        quiet_s: 0,
        tool_running: false,
        attention: "unreachable",
        error: remote(failure("pane-failed", "pane-5")),
      }),
      row("V-6", "vm", { attention: "gone" }),
      row("V-7", "vm", { idle_s: 107, quiet_s: 17, tool_running: null, ...quiet }),
      row("V-8", "vm", { state: "gone", attention: "gone" }),
    ]);
  });
});

describe("devd scan: a machine's call fails as a whole", () => {
  test.each<[string, TransportError]>([
    ["unreachable", { kind: "unreachable", detail: "no route" }],
    ["timed out", { kind: "timeout", timeoutMs: 1 }],
  ])(
    "%s: each worker row has the facts of a failed status read; HQ's row is kept",
    async (_what, e) => {
      const rig = scanRig(MIXED);
      rig.setDown(e);
      const r = await rig.scan();
      expect(r.code).toBe(0);
      // The error the per-read path's status read gives for the same failing transport.
      const probe = routedTransport(() => err(e));
      const status = await runnerFor("vm", workerClient(probe), rig.hqRunner).status({
        sessionId: rig.id("V-1"),
        name: "eng:V-1",
        runtime: "fake",
        handle: "h",
      });
      if (status.ok) throw new Error("the probe transport should fail");
      const failed = { attention: "unreachable", error: describeSessionError(status.error) };
      expect(rowsOf(r.out)).toEqual([
        row("A-1", "hq", { idle_s: 90, quiet_s: 9, tool_running: true }),
        ...LIVE_VM.map((c) => row(c, "vm", failed)),
        row("V-8", "vm", { state: "gone", attention: "gone" }),
      ]);
    },
  );

  test("a failed reply fails each worker row as a failed status reply does", async () => {
    const rig = scanRig(MIXED.filter((x) => x.machine === "vm"));
    const reply = ran(1, `${JSON.stringify({ result: "failed", reason: "store locked" })}\n`);
    const probe = routedTransport(() => reply);
    const status = await runnerFor("vm", workerClient(probe), rig.hqRunner).status({
      sessionId: rig.id("V-1"),
      name: "eng:V-1",
      runtime: "fake",
      handle: "h",
    });
    if (status.ok) throw new Error("the probe reply should fail");
    const batch = await runnerFor("vm", workerClient(probe), rig.hqRunner).scan?.(
      [{ sessionId: rig.id("V-1"), name: "eng:V-1", runtime: "fake", handle: "h" }],
      40,
    );
    expect(batch).toEqual(err(status.error));
  });
});

describe("devd scan: the scan_read record", () => {
  test("one record per machine with every id and each status as read", async () => {
    const rig = scanRig(MIXED);
    expect((await rig.scan()).code).toBe(0);
    const records = scanReadsOf(rig.logLines());
    expect(records.map((x) => [x.machine, x.sessions, x.statuses])).toEqual([
      ["hq", [rig.id("A-1")], ["running"]],
      [
        "vm",
        LIVE_VM.map((c) => rig.id(c)),
        LIVE_VM.map((c) => (c === "V-6" ? "stopped" : "running")),
      ],
    ]);
  });

  test("a status error and a no-pane status are logged as read", async () => {
    const rig = scanRig([
      { card: "V-1", machine: "vm", status: ok("no-pane") },
      { card: "V-2", machine: "vm", status: err(failure("status-failed", "s-2")) },
      { card: "V-3", machine: "vm" },
    ]);
    expect((await rig.scan()).code).toBe(0);
    expect(scanReadsOf(rig.logLines()).map((x) => x.statuses)).toEqual([
      ["no-pane", "status-failed", "running"],
    ]);
  });

  test("a call that failed as a whole logs the status error kind for each id", async () => {
    const rig = scanRig(MIXED);
    rig.setDown({ kind: "unreachable", detail: "no route" });
    expect((await rig.scan()).code).toBe(0);
    const vm = scanReadsOf(rig.logLines()).filter((x) => x.machine === "vm");
    expect(vm.map((x) => [x.sessions, x.statuses])).toEqual([
      [LIVE_VM.map((c) => rig.id(c)), LIVE_VM.map(() => "status-failed")],
    ]);
  });
});

describe("devd scan: a worker too old for the scan verb", () => {
  test("its rows are not read this pass and keep their state; a worker that answers is read", async () => {
    const rig = scanRig(MIXED);
    rig.setOldWorker(true);
    const before = await rig.scan();
    expect(before.code).toBe(0);
    // The one call was the scan verb, which the old worker refused; no per-read call followed.
    expect(rig.calls.map((c) => c.argv.join(" "))).toEqual(["devd worker scan"]);
    expect(rig.vmRunner.reads).toEqual([]);
    const notRead = {
      attention: "not-read",
      error:
        "not read this pass: machine vm: the devd on vm does not know the scan verb: run devd machine sync",
    };
    expect(rowsOf(before.out)).toEqual([
      row("A-1", "hq", { idle_s: 90, quiet_s: 9, tool_running: true }),
      ...LIVE_VM.map((c) => row(c, "vm", notRead)),
      row("V-8", "vm", { state: "gone", attention: "gone" }),
    ]);
    expect(
      scanReadsOf(rig.logLines())
        .filter((x) => x.machine === "vm")
        .map((x) => [x.sessions, x.statuses]),
    ).toEqual([[LIVE_VM.map((c) => rig.id(c)), LIVE_VM.map(() => "worker-too-old")]]);

    rig.setOldWorker(false);
    const after = await rig.scan();
    expect(after.code).toBe(0);
    const v1 = rowsOf(after.out).find((x) => x.card_id === "V-1");
    expect(v1).toEqual(row("V-1", "vm", { idle_s: 101, quiet_s: 11, tool_running: true }));
  });

  test("another usage exit of the scan verb is a failed status read, not an old worker", async () => {
    const rig = scanRig(MIXED.filter((x) => x.machine === "vm"));
    const refused = ran(2, `${JSON.stringify({ result: "failed", reason: "bad request" })}\n`);
    const batch = await runnerFor(
      "vm",
      workerClient(routedTransport(() => refused)),
      rig.hqRunner,
    ).scan?.([{ sessionId: rig.id("V-1"), name: "eng:V-1", runtime: "fake", handle: "h" }], 40);
    expect(batch?.ok).toBe(false);
    if (batch === undefined || batch.ok) throw new Error("the refused reply should fail");
    expect(batch.error.kind).toBe("status-failed");
  });
});

describe("devd scan: machines are read side by side", () => {
  test("a hung HQ read delays no worker: its rows and scan_read record come before HQ's deadline", async () => {
    const rig = scanRig([
      { card: "A-1", machine: "hq" },
      { card: "V-1", machine: "vm", idle: ok(101) },
    ]);
    const hung = rig.id("A-1");
    // HQ's own session never answers its status read.
    rig.hqRunner.status = (): Promise<Result<SessionStatus, SessionError>> => new Promise(() => {});
    const clock = new FakeClock(1_800_000_000_000);
    let settled = false;
    const call = rig.scan(clock).finally(() => {
      settled = true;
    });
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    const vmRecords = () => scanReadsOf(rig.logLines()).filter((x) => x.machine === "vm");
    for (let i = 0; i < 2_000 && vmRecords().length === 0; i++) await turn();
    // The worker's rows are read and logged while HQ's read still hangs.
    expect(vmRecords().map((x) => [x.sessions, x.statuses])).toEqual([
      [[rig.id("V-1")], ["running"]],
    ]);
    expect(settled).toBe(false);
    clock.advance(SCAN_SESSION_DEADLINE_MS);
    const r = await call;
    expect(r.code).toBe(0);
    const rows = rowsOf(r.out);
    expect(rows.find((x) => x.card_id === "V-1")).toMatchObject({ idle_s: 101, error: null });
    expect(rows.find((x) => x.card_id === "A-1")?.error).toContain(SCAN_LATE_REASON);
    expect(scanReadsOf(rig.logLines()).find((x) => x.machine === "hq")).toMatchObject({
      sessions: [hung],
      statuses: ["status-failed"],
    });
  });
});

describe("devd scan: a read the session deadline cuts", () => {
  type Verb = "activity" | "idle" | "pane";
  const VERBS: Verb[] = ["activity", "idle", "pane"];
  /** The row facts the reads before the cut read give, and the reads it allows. */
  const KEPT: Record<Verb, Record<string, unknown>> = {
    activity: { quiet_s: null, tool_running: null, idle_s: null },
    idle: { quiet_s: 11, tool_running: true, idle_s: null },
    pane: { quiet_s: 11, tool_running: true, idle_s: 101 },
  };
  const MACHINES: ("vm" | "hq")[] = ["vm", "hq"];

  for (const machine of MACHINES)
    for (const verb of VERBS)
      test(`${machine}: a hung ${verb} read fails as late and keeps the reads before it`, async () => {
        const rig = scanRig([
          {
            card: "C-1",
            machine,
            activity: ok({ quiet_s: 11, tool_running: true }),
            idle: ok(101),
          },
        ]);
        const runner = machine === "vm" ? rig.vmRunner : rig.hqRunner;
        const started: string[] = [];
        const hang = (name: string) => {
          started.push(name);
          return new Promise<never>(() => {});
        };
        // Records each read the scan starts; the chosen one never answers.
        const status = runner.status.bind(runner);
        runner.status = (s) => {
          started.push("status");
          return status(s);
        };
        const activity = runner.activity.bind(runner);
        runner.activity = (s) => (verb === "activity" ? hang(verb) : activity(s));
        const idle = runner.idle.bind(runner);
        runner.idle = (s) => (verb === "idle" ? hang(verb) : idle(s));
        const pane = runner.pane.bind(runner);
        runner.pane = (s, n, o) => (verb === "pane" ? hang(verb) : pane(s, n, o));
        const clock = new FakeClock(1_800_000_000_000);
        rig.setWorkerClock(clock);
        const call = rig.scan(clock);
        const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
        for (let i = 0; i < 2_000 && !started.includes(verb); i++) await turn();
        expect(started).toContain(verb);
        clock.advance(SCAN_SESSION_DEADLINE_MS);
        const r = await call;
        expect(r.code).toBe(0);
        const [row] = rowsOf(r.out);
        expect(row).toMatchObject({ ...KEPT[verb], attention: "unreachable" });
        expect(String(row?.error)).toContain(SCAN_LATE_REASON);
        // No read after the cut one started.
        const others = VERBS.slice(VERBS.indexOf(verb) + 1);
        expect(runner.reads.filter((x) => others.some((v) => v === x.verb))).toEqual([]);
        expect(runner.paneCalls).toEqual([]);
        expect(scanReadsOf(rig.logLines()).map((x) => [x.machine, x.sessions, x.statuses])).toEqual(
          [[machine, [rig.id("C-1")], ["running"]]],
        );
      });
});
