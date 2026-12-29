/** The retro schedule: one run per calendar day by default, one per ISO week with `every: week`. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Monday 2026-12-07 00:00 UTC. */
const MONDAY = Date.UTC(2026, 11, 7);

/** Quiet hours 09:00 to 10:00 UTC cover the configured hour (9). */
const base: Config = {
  connections: {},
  projects: {},
  em: { timezone: "UTC", quiet_start: "09:00", quiet_end: "10:00" },
  retro: { enabled: true, hour: 9 },
  models: { retro: "claude-opus-5-5" },
};

function world(config: Config) {
  const home = tempDir();
  const clock = new FakeClock(MONDAY);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  // Two names of one kind: a retro run has a pair to compare, so it starts a session.
  store.addGapResource("p", "credential", "key-a");
  store.addGapResource("p", "credential", "key-b");
  const spawns: string[][] = [];
  const ctx: RetroDeps = {
    config,
    store,
    env: { HOME: home, DEVD_HOME: home },
    spawn: async (argv) => {
      spawns.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    stop: async () => null,
    fail: () => {},
  };
  const tickAt = async (ms: number) => {
    clock.advance(MONDAY + ms - clock.now());
    await retroStep(ctx, clock.now());
  };
  return { store, spawns, tickAt };
}

const starts = (store: Store) =>
  store.eventsOfKind("retro.start").map((e): [unknown, number] => [e.data.period, e.at]);

describe("retro.every day (the default)", () => {
  test("one start per calendar day, the second after quiet hours, none twice a day", async () => {
    const w = world(base);
    await w.tickAt(8 * HOUR); // before the hour
    await w.tickAt(10 * HOUR + 5 * 60_000); // day 1
    await w.tickAt(15 * HOUR);
    await w.tickAt(DAY + 9 * HOUR + 30 * 60_000); // day 2, in quiet hours
    expect(starts(w.store)).toHaveLength(1);
    await w.tickAt(DAY + 10 * HOUR + 5 * 60_000); // day 2, first tick after quiet hours
    await w.tickAt(DAY + 23 * HOUR);
    await w.tickAt(2 * DAY + 10 * HOUR + 5 * 60_000); // day 3
    await w.tickAt(2 * DAY + 12 * HOUR);
    expect(starts(w.store)).toEqual([
      ["2026-12-07", MONDAY + 10 * HOUR + 5 * 60_000],
      ["2026-12-08", MONDAY + DAY + 10 * HOUR + 5 * 60_000],
      ["2026-12-09", MONDAY + 2 * DAY + 10 * HOUR + 5 * 60_000],
    ]);
    expect(w.spawns.map((a) => a.slice(0, 4))).toEqual([
      ["spawn", "retro", "--period", "2026-12-07"],
      ["spawn", "retro", "--period", "2026-12-08"],
      ["spawn", "retro", "--period", "2026-12-09"],
    ]);
  });

  test("a stored start with a week blocks no daily start, and retro.weekday is ignored", async () => {
    const w = world({ ...base, retro: { enabled: true, hour: 9, weekday: 3 } });
    w.store.appendEvent("retro.start", { week: "2026-W50" });
    await w.tickAt(10 * HOUR + 5 * 60_000); // a Monday, the weekday is 3
    expect(starts(w.store).map(([p]) => p)).toEqual([undefined, "2026-12-07"]);
    expect(w.spawns).toHaveLength(1);
  });
});

describe("retro.every week", () => {
  test("one start per ISO week, and a stored week blocks its own week", async () => {
    const w = world({ ...base, retro: { enabled: true, every: "week", weekday: 1, hour: 9 } });
    w.store.appendEvent("retro.start", { week: "2026-W50" });
    for (const day of [0, 1, 2, 6]) await w.tickAt(day * DAY + 10 * HOUR + 5 * 60_000);
    expect(w.spawns).toHaveLength(0);
    for (const day of [7, 8, 9, 13]) await w.tickAt(day * DAY + 10 * HOUR + 5 * 60_000);
    expect(w.spawns.map((a) => a[3])).toEqual(["2026-W51"]);
    await w.tickAt(14 * DAY + 10 * HOUR + 5 * 60_000);
    expect(w.spawns.map((a) => a[3])).toEqual(["2026-W51", "2026-W52"]);
  });
});
