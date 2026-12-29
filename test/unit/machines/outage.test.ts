import { describe, expect, test } from "bun:test";

const MIN = 60_000;

/** Loads the module inside the test, so a base without it fails by assertion. */
async function newTracker() {
  const mod = await import("../../../src/machines/outage.ts").catch(() => null);
  expect(mod?.OutageTracker).toBeDefined();
  expect(mod?.OUTAGE_REPORT_AFTER_MS).toBe(15 * MIN);
  if (mod === undefined || mod === null) throw new Error("unreachable");
  return new mod.OutageTracker();
}

/** Observes `machine` as silent at each minute and returns the minutes that reported. */
function silentRun(
  t: Awaited<ReturnType<typeof newTracker>>,
  machine: string,
  minutes: readonly number[],
): { reported: number[]; silent: Map<number, number> } {
  const reported: number[] = [];
  const silent = new Map<number, number>();
  for (const m of minutes) {
    const r = t.observe(machine, false, m * MIN);
    if (r.report) reported.push(m);
    silent.set(m, r.silentMs);
  }
  return { reported, silent };
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("OutageTracker", () => {
  test("reports once per outage, at minute 15, checked every minute", async () => {
    const t = await newTracker();
    const { reported, silent } = silentRun(t, "w", range(0, 40));
    expect(reported).toEqual([15]);
    for (const m of range(0, 40)) expect(silent.get(m)).toBe(m * MIN);
  });

  test("reports at the first observation at or after 15 minutes, checked every 7", async () => {
    const t = await newTracker();
    const { reported } = silentRun(t, "w", [0, 7, 14, 21, 28, 35, 42]);
    expect(reported).toEqual([21]);
  });

  test("an answer ends the outage and the next silence reports once more", async () => {
    const t = await newTracker();
    expect(silentRun(t, "w", range(0, 40)).reported).toEqual([15]);
    expect(t.observe("w", true, 41 * MIN)).toEqual({ report: false, silentMs: 0 });
    expect(silentRun(t, "w", range(42, 60)).reported).toEqual([57]);
  });

  test("a worker that answers at minute 14 starts a new outage at minute 15", async () => {
    const t = await newTracker();
    expect(silentRun(t, "w", range(0, 13)).reported).toEqual([]);
    expect(t.observe("w", true, 14 * MIN)).toEqual({ report: false, silentMs: 0 });
    expect(silentRun(t, "w", range(15, 40)).reported).toEqual([30]);
  });

  test("an answer from a worker with no outage reports nothing", async () => {
    const t = await newTracker();
    expect(t.observe("w", true, 5 * MIN)).toEqual({ report: false, silentMs: 0 });
  });

  test("machines have independent outages", async () => {
    const t = await newTracker();
    const reportedA: number[] = [];
    const reportedB: number[] = [];
    for (const m of range(0, 40)) {
      if (t.observe("a", false, m * MIN).report) reportedA.push(m);
      if (m >= 10 && t.observe("b", false, m * MIN).report) reportedB.push(m);
    }
    expect(reportedA).toEqual([15]);
    expect(reportedB).toEqual([25]);
  });

  test("an answer from one machine does not clear another", async () => {
    const t = await newTracker();
    t.observe("a", false, 0);
    t.observe("b", false, 0);
    t.observe("b", true, 10 * MIN);
    expect(t.observe("a", false, 15 * MIN)).toEqual({ report: true, silentMs: 15 * MIN });
  });

  test("a time before the outage start gives zero and keeps the start", async () => {
    const t = await newTracker();
    t.observe("w", false, 10 * MIN);
    expect(t.observe("w", false, 5 * MIN)).toEqual({ report: false, silentMs: 0 });
    expect(t.observe("w", false, 24 * MIN)).toEqual({ report: false, silentMs: 14 * MIN });
    expect(t.observe("w", false, 25 * MIN)).toEqual({ report: true, silentMs: 15 * MIN });
  });
});
