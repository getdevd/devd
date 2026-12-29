import { describe, expect, test } from "bun:test";
import type { TimeEvent, TimeSession } from "../../../src/metrics/time.ts";

type TimeModule = typeof import("../../../src/metrics/time.ts");

const M = 60_000;

function sess(id: string, startMin: number, over: Partial<TimeSession> = {}): TimeSession {
  return { session_id: id, role: "engineer", machine: "w1", started_at: startMin * M, ...over };
}

/** Events get rising ids in the order given. */
function evs(...list: [number, string, Record<string, unknown>][]): TimeEvent[] {
  return list.map(([min, kind, data], i) => ({ id: i + 1, at: min * M, kind, data }));
}

const win = { since: 0, now: 100 * M };

/** Loads the module inside the test, so a base without it fails by assertion. */
async function loadBuild(): Promise<TimeModule["buildTimeReport"]> {
  const mod = await import("../../../src/metrics/time.ts").catch(() => null);
  expect(mod?.buildTimeReport).toBeDefined();
  if (mod === null) throw new Error("src/metrics/time.ts does not load");
  return mod.buildTimeReport;
}

describe("buildTimeReport", () => {
  test("splits one Engineer's timeline", async () => {
    const buildTimeReport = await loadBuild();
    const e = evs(
      [10, "session.idle", { session: "a" }],
      [20, "session.active", { session: "a" }],
      [30, "card.blocked", { session: "a", card: "A-1" }],
      [30, "session.exit", { session: "a", reason: "done" }],
      [50, "session.resume", { session: "a" }],
      [60, "session.exit", { session: "a", reason: null }],
      [70, "session.resume", { session: "a" }],
      [80, "session.exit", { session: "a", reason: "done" }],
    );
    const r = buildTimeReport([sess("a", 0)], e, win);
    const s = r.sessions[0];
    expect([s?.working, s?.idle, s?.blocked, s?.down]).toEqual([40 * M, 10 * M, 20 * M, 10 * M]);
    expect(r.machines[0]?.no_session).toBe(50 * M);
    expect(r.blocked.count).toBe(1);
    expect(r.blocked.median).toBe(20 * M);
  });

  for (const sameTime of [false, true]) {
    test(`a later card.done keeps a null exit down (same timestamp: ${sameTime})`, async () => {
      const buildTimeReport = await loadBuild();
      const e = evs(
        [10, "card.blocked", { session: "a" }],
        [sameTime ? 10 : 11, "card.done", { session: "a" }],
        [sameTime ? 10 : 12, "session.exit", { session: "a", reason: null }],
        [20, "session.resume", { session: "a" }],
      );
      const s = buildTimeReport([sess("a", 0)], e, win).sessions[0];
      expect(s?.down).toBe((sameTime ? 10 : 8) * M);
      expect(s?.blocked).toBe(0);
    });
  }

  test("overlapping sessions merge for no_session; role filter keeps it", async () => {
    const buildTimeReport = await loadBuild();
    const e: TimeEvent[] = evs(
      [60, "session.exit", { session: "a", reason: "done" }],
      [90, "session.exit", { session: "b", reason: "done" }],
    );
    const sessions = [sess("a", 0), sess("b", 30)];
    const all = buildTimeReport(sessions, e, win);
    expect(all.machines[0]?.working).toBe(120 * M);
    expect(all.machines[0]?.no_session).toBe(10 * M);
    const tl = buildTimeReport(sessions, e, win, "tl");
    expect(tl.machines[0]?.working).toBe(0);
    expect(tl.machines[0]?.no_session).toBe(10 * M);
  });

  test("clips at since and flags idle_unknown", async () => {
    const buildTimeReport = await loadBuild();
    const e = evs([40, "session.idle", { session: "z" }], [45, "session.active", { session: "z" }]);
    const r = buildTimeReport([sess("old", 30), sess("new", 50)], e, {
      since: 40 * M,
      now: 100 * M,
    });
    expect(r.sessions[0]?.working).toBe(60 * M);
    expect(r.sessions[0]?.idle_unknown).toBe(true);
    expect(r.sessions[1]?.idle_unknown).toBe(false);
    expect(buildTimeReport([sess("n", 0)], [], win).sessions[0]?.idle_unknown).toBe(true);
  });

  test("a resume of a live session restarts it as working", async () => {
    const buildTimeReport = await loadBuild();
    const e = evs(
      [10, "session.idle", { session: "a" }],
      [20, "session.resume", { session: "a" }],
      [30, "session.exit", { session: "a", reason: "done" }],
    );
    const s = buildTimeReport([sess("a", 0)], e, win).sessions[0];
    expect([s?.working, s?.idle]).toEqual([20 * M, 10 * M]);
  });
});
