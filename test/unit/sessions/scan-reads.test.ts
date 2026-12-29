import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import {
  type ScanReads,
  type SessionError,
  type SessionRef,
  type SessionRunner,
  type SessionStatus,
  scanReads,
} from "../../../src/sessions/runner.ts";
import { SCAN_LATE_REASON, SCAN_SESSION_DEADLINE_MS } from "../../../src/sessions/scan-deadline.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";

const fail = (kind: "status-failed" | "idle-failed" | "pane-failed", gone?: true): SessionError =>
  kind === "pane-failed"
    ? { kind, detail: "boom", ...(gone === true ? { gone } : {}) }
    : { kind, detail: "boom" };

/** Each stop point, with failing sessions between sessions whose four reads all succeed. */
const STOPS: { name: string; set: (r: FakeSessionRunner, id: string) => void; reads: string[] }[] =
  [
    { name: "ok-1", set: () => {}, reads: ["status", "activity", "idle", "pane"] },
    {
      name: "status-fails",
      set: (r, id) => r.statusOf.set(id, err(fail("status-failed"))),
      reads: ["status"],
    },
    { name: "ok-2", set: () => {}, reads: ["status", "activity", "idle", "pane"] },
    { name: "stopped", set: (r, id) => r.statusOf.set(id, ok("stopped")), reads: ["status"] },
    { name: "no-pane", set: (r, id) => r.statusOf.set(id, ok("no-pane")), reads: ["status"] },
    {
      name: "activity-fails",
      set: (r, id) => r.activityOf.set(id, err(fail("idle-failed"))),
      reads: ["status", "activity"],
    },
    { name: "ok-3", set: () => {}, reads: ["status", "activity", "idle", "pane"] },
    {
      name: "idle-fails",
      set: (r, id) => r.idleOf.set(id, err(fail("idle-failed"))),
      reads: ["status", "activity", "idle"],
    },
    {
      name: "pane-fails",
      set: (r, id) => r.paneOf.set(id, err(fail("pane-failed"))),
      reads: ["status", "activity", "idle", "pane"],
    },
    {
      name: "pane-gone",
      set: (r, id) => r.paneOf.set(id, err(fail("pane-failed", true))),
      reads: ["status", "activity", "idle", "pane"],
    },
    { name: "ok-4", set: () => {}, reads: ["status", "activity", "idle", "pane"] },
  ];

const ref = (i: number): SessionRef => ({
  sessionId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  name: `eng:A-${i + 1}`,
  runtime: "fake",
  handle: "h",
});

/** A runner on this host with every stop point seeded, and no `scan` of its own. */
function local() {
  const fake = new FakeSessionRunner(async () => {
    throw new Error("no devd call");
  });
  STOPS.forEach((s, i) => {
    const id = ref(i).sessionId;
    fake.statusOf.set(id, ok("running"));
    fake.activityOf.set(id, ok({ quiet_s: i, tool_running: false }));
    fake.idleOf.set(id, ok(i * 10));
    fake.paneOf.set(id, ok(`pane ${i}`));
    s.set(fake, id);
  });
  // Hides the fake's own `scan`, so the reads run as they do for a local runner.
  const runner: SessionRunner = new Proxy(fake, {
    get(target, prop) {
      if (prop === "scan") return undefined;
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { fake, runner };
}

describe("scan reads on this host", () => {
  test("each session's reads run in order and stop at its own stop point", async () => {
    const { fake, runner } = local();
    expect(runner.scan).toBeUndefined();
    const res = await scanReads(
      runner,
      STOPS.map((_, i) => ref(i)),
      40,
      new FakeClock(0),
    );
    expect(res.ok).toBe(true);
    // The sessions are read side by side, so only each session's own order is fixed.
    STOPS.forEach((s, i) => {
      const own = fake.reads.filter((r) => r.sessionId === ref(i).sessionId);
      expect(own.map((r) => r.verb)).toEqual(s.reads);
    });
    const panes = fake.reads.filter((r) => r.verb === "pane");
    expect(panes.length).toBeGreaterThan(0);
    expect(panes.every((r) => r.lines === 40)).toBe(true);
    expect(fake.paneCalls.every((c) => c.styled === undefined)).toBe(true);
  });

  test("each session's reads hold only the reads it made, with their own values", async () => {
    const { runner } = local();
    const res = await scanReads(
      runner,
      STOPS.map((_, i) => ref(i)),
      40,
      new FakeClock(0),
    );
    if (!res.ok) throw new Error("the local reads cannot fail as a whole");
    const keys = (r: ScanReads) =>
      ["status", "activity", "idle", "pane"].filter((k) => Reflect.get(r, k) !== undefined);
    expect(res.value.map((r) => r.sessionId)).toEqual(STOPS.map((_, i) => ref(i).sessionId));
    expect(res.value.map(keys)).toEqual(STOPS.map((s) => s.reads));
    // The last session's facts are its own, after the failures before it.
    const last = STOPS.length - 1;
    expect(res.value[last]).toEqual({
      sessionId: ref(last).sessionId,
      status: ok("running"),
      activity: ok({ quiet_s: last, tool_running: false }),
      idle: ok(last * 10),
      pane: ok(`pane ${last}`),
    });
    expect(res.value[9]?.pane).toEqual(err(fail("pane-failed", true)));
  });

  test("a hung session between two healthy ones fails alone at the deadline", async () => {
    const { fake, runner } = local();
    const hung = ref(1).sessionId;
    // The middle session's status read never answers.
    const status = fake.status.bind(fake);
    fake.status = (s: SessionRef): Promise<Result<SessionStatus, SessionError>> =>
      s.sessionId === hung ? new Promise(() => {}) : status(s);
    const clock = new FakeClock(0);
    let settled = false;
    const call = scanReads(runner, [ref(0), ref(1), ref(2)], 40, clock).finally(() => {
      settled = true;
    });
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    const panes = () => fake.reads.filter((r) => r.verb === "pane").length;
    for (let i = 0; i < 2_000 && panes() < 2; i++) await turn();
    // Both healthy sessions are read in full while the hung one still waits.
    expect(panes()).toBe(2);
    clock.advance(SCAN_SESSION_DEADLINE_MS - 1);
    for (let i = 0; i < 20; i++) await turn();
    expect(settled).toBe(false);
    clock.advance(1);
    const res = await call;
    if (!res.ok) throw new Error("the local reads cannot fail as a whole");
    expect(res.value[0]?.pane).toEqual(ok("pane 0"));
    expect(res.value[2]?.pane).toEqual(ok("pane 2"));
    expect(res.value[1]).toEqual({
      sessionId: hung,
      status: err({ kind: "status-failed", detail: SCAN_LATE_REASON }),
    });
  });

  test("each read is given what is left of the session's deadline", async () => {
    const { fake, runner } = local();
    const clock = new FakeClock(0);
    const limits: (number | undefined)[] = [];
    const status = fake.status.bind(fake);
    // The status read takes 4 s of the clock.
    fake.status = (s: SessionRef, opts?: { readonly timeoutMs?: number }) => {
      limits.push(opts?.timeoutMs);
      return new Promise<Result<SessionStatus, SessionError>>((resolve) => {
        clock.timer(4_000, () => resolve(status(s)));
      });
    };
    const pane = fake.pane.bind(fake);
    fake.pane = (s: SessionRef, n: number, opts?: { readonly timeoutMs?: number }) => {
      limits.push(opts?.timeoutMs);
      return pane(s, n);
    };
    const call = scanReads(runner, [ref(0)], 40, clock);
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (let i = 0; i < 2_000 && limits.length === 0; i++) await turn();
    clock.advance(4_000);
    expect((await call).ok).toBe(true);
    expect(limits).toEqual([SCAN_SESSION_DEADLINE_MS, SCAN_SESSION_DEADLINE_MS - 4_000]);
  });
});
