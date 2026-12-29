import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world(retro: Record<string, unknown>, zone: string, at: number, quiet = true) {
  const home = tempDir();
  const clock = new FakeClock(at);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const spawned: (readonly string[])[] = [];
  const ctx: RetroDeps = {
    config: Config.parse({
      connections: {},
      projects: {},
      // Quiet hours keep the retro run itself from starting, so a test stores the summary.
      em: { timezone: zone, ...(quiet ? { quiet_start: "00:00", quiet_end: "23:59" } : {}) },
      retro,
      models: { retro: "claude-opus-5-5" },
    }),
    store,
    env: { HOME: home, DEVD_HOME: home },
    spawn: async (argv) => {
      spawned.push(argv);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    stop: async () => null,
    fail: (f) => {
      throw new Error(f);
    },
  };
  /** The period has run: its start and its summary are stored. */
  const summarised = (period: string) => {
    store.appendEvent("retro.start", { period });
    store.appendEvent("retro.summary", { period });
  };
  const queued = () => store.eventsOfKind("retro.solve-queued").map((e) => e.data.period);
  return { ctx, clock, store, spawned, summarised, queued };
}

const DAY = 86_400_000;

describe("the tick queues the slow loop", () => {
  test("one event per period after its summary, no model call, none on a second pass", async () => {
    const w = world({ enabled: true, hour: 9 }, "UTC", Date.UTC(2026, 11, 10, 10));
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual([]);
    w.summarised("2026-12-10");
    const before = w.spawned.length;
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual(["2026-12-10"]);
    expect(w.spawned.length).toBe(before);
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual(["2026-12-10"]);
  });

  test("a disabled retro queues nothing", async () => {
    const w = world({ enabled: false, hour: 9 }, "UTC", Date.UTC(2026, 11, 10, 10));
    w.summarised("2026-12-10");
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual([]);
  });

  test("a period with no summary is not queued", async () => {
    const w = world({ enabled: true, hour: 9 }, "UTC", Date.UTC(2026, 11, 10, 10));
    w.store.appendEvent("retro.start", { period: "2026-12-09" });
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual([]);
  });

  test("daily periods in Pacific/Auckland queue once per local period, over two UTC days", async () => {
    const first = Date.UTC(2026, 11, 10, 22); // 11 Dec 11:00 in Auckland, 10 Dec in UTC
    const w = world({ enabled: true, hour: 9 }, "Pacific/Auckland", first);
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual([]);
    w.summarised("2026-12-11");
    await retroStep(w.ctx, w.clock.now());
    // Later the same local day, still before the next local retro hour: no second event.
    w.clock.advance(6 * 3_600_000);
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual(["2026-12-11"]);
    // The next local day, which is the next UTC day too.
    w.clock.advance(DAY - 6 * 3_600_000);
    w.summarised("2026-12-12");
    await retroStep(w.ctx, w.clock.now());
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual(["2026-12-11", "2026-12-12"]);
  });

  test("a weekly retro queues the ISO week of its own period source", async () => {
    const w = world(
      { enabled: true, every: "week", weekday: 1, hour: 9 },
      "UTC",
      Date.UTC(2026, 11, 7, 10),
    );
    w.summarised("2026-W50");
    await retroStep(w.ctx, w.clock.now());
    await retroStep(w.ctx, w.clock.now());
    expect(w.queued()).toEqual(["2026-W50"]);
  });
});
