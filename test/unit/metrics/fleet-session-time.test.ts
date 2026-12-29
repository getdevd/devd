import { expect, test } from "bun:test";
import type { Pricer } from "../../../src/metrics/cost.ts";
import type { FleetEvent, FleetInput, FleetSession } from "../../../src/metrics/fleet.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY0 = Date.UTC(2026, 11, 4);

const ev = (at: number, kind: string, data: Record<string, unknown>): FleetEvent => ({
  at,
  kind,
  data,
});
const sess = (id: string, over: Partial<FleetSession> = {}): FleetSession => ({
  session_id: id,
  role: "engineer",
  card_id: null,
  project: "p",
  machine: "hq",
  runtime: "claude",
  status: "running",
  started_at: DAY0,
  ...over,
});
const PRICE = { input: 1, cache_write: 1, cache_read: 1, output: 1 };
const pricer: Pricer = {
  price: (t) => (t.model === "priced" ? { ...PRICE, source: "t" } : null),
  provider: (t) => (t.runtime === "codex" ? "openai" : "anthropic"),
};

const load = async () => {
  const mod = await import("../../../src/metrics/fleet.ts").catch(() => null);
  expect(mod?.buildFleet).toBeDefined();
  if (mod === null) throw new Error("fleet module missing");
  return mod.buildFleet;
};

const base = (over: Partial<FleetInput>): FleetInput => ({
  window: { start: DAY0, end: DAY0 + 24 * HOUR },
  events: [],
  sessions: [],
  cardClasses: new Map(),
  turns: [],
  pricer,
  capacity: [],
  version: "t",
  ...over,
});

test("session time matches the time report over the same window", async () => {
  const build = await load();
  const { buildTimeReport } = await import("../../../src/metrics/time.ts");
  const start = DAY0 + HOUR;
  const sessions = [sess("s", { card_id: "A", started_at: start })];
  const events = [
    ev(start + 10 * MIN, "session.idle", { session: "s" }),
    ev(start + 40 * MIN, "session.active", { session: "s" }),
    ev(start + 50 * MIN, "session.exit", { session: "s", reason: "blocked" }),
  ];
  const window = { start: DAY0, end: DAY0 + 2 * HOUR };
  const fleet = build(base({ window, sessions, events })).totals.session_time;
  expect(fleet).toBeDefined();
  if (fleet === undefined) return;
  const time = buildTimeReport(
    sessions,
    events.map((e, id) => ({ ...e, id })),
    { since: window.start, now: window.end },
  );
  const m = time.machines[0];
  expect(fleet.working_min).toBe((m?.working ?? 0) / MIN);
  expect(fleet.idle_min).toBe((m?.idle ?? 0) / MIN);
  expect(fleet.blocked_min).toBe((m?.blocked ?? 0) / MIN);
  expect(fleet.working_min).toBe(20);
  expect(fleet.idle_min).toBe(30);
});

test("unpriced coverage names the model of each role and provider", async () => {
  const build = await load();
  const report = build(
    base({
      sessions: [sess("t", { role: "tl" })],
      turns: [
        {
          session_id: "t",
          runtime: "claude",
          model: "no-row-model",
          at: DAY0 + HOUR,
          input: 1,
          cache_read: 0,
          cache_write: 0,
          output: 1,
        },
      ],
    }),
  );
  expect(report.days[0]?.price_coverage.no_price).toEqual([
    { role: "tl", provider: "anthropic", tokens: 2, models: ["no-row-model"] },
  ]);
});
