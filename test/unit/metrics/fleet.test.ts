import { expect, spyOn, test } from "bun:test";
import type { Pricer } from "../../../src/metrics/cost.ts";
import type {
  FleetEvent,
  FleetInput,
  FleetSession,
  FleetTurn,
} from "../../../src/metrics/fleet.ts";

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

test("retries and resumes count one verified issue; landed-only and done-only are separate", async () => {
  const build = await load();
  const t = DAY0 + 5 * HOUR;
  const report = build(
    base({
      sessions: [
        sess("s1", { card_id: "A", started_at: t - HOUR }),
        sess("s2", { card_id: "A", started_at: t }),
        sess("s3", { card_id: "B", started_at: t }),
      ],
      events: [
        ev(t, "session.resume", { session: "s1" }),
        ev(t, "pmv.verdict", { card: "A", verdict: "PASS" }),
        ev(t + MIN, "pmv.verdict", { card: "A", verdict: "PASS" }),
        ev(t, "pmv.verdict", { card: "B", verdict: "PASS" }),
        ev(t, "card.landed", { card: "A" }),
        ev(t, "card.landed", { card: "C" }),
        ev(t, "card.done", { card: "A" }),
        ev(t, "card.done", { card: "D" }),
      ],
    }),
  );
  const day = report.days[0];
  expect(day?.verified_issues).toBe(2);
  expect(day?.landed_only_issues).toBe(1);
  expect(day?.done_only_issues).toBe(1);
});

test("a runnable issue and three free slots give ten preventable minutes", async () => {
  const build = await load();
  const t0 = DAY0 + HOUR;
  const report = build(
    base({
      window: { start: t0, end: t0 + 10 * MIN },
      capacity: [{ at: DAY0, slots: 4, machine: "hq" }],
      cardRepos: new Map([["X", "r"]]),
      machineRepos: new Map([["hq", new Set(["r"])]]),
      sessions: [sess("busy", { started_at: DAY0 })],
      events: [
        ev(DAY0, "session.idle", { session: "busy" }),
        ev(t0 - MIN, "card.moved", { card: "X", state: "ready" }),
        ev(t0 - MIN, "spec.review", { card: "X", verdict: "PASS" }),
      ],
    }),
  );
  expect(report.totals.preventable_slot_minutes).toBe(10);
  expect(report.totals.occupied_idle_slot_minutes).toBe(10);
});

test("configured slot-hours sum each interval; no capacity is unknown", async () => {
  const build = await load();
  const window = { start: DAY0, end: DAY0 + 2 * HOUR };
  const known = build(
    base({
      window,
      capacity: [
        { at: DAY0, slots: 6 },
        { at: DAY0 + HOUR, slots: 10 },
      ],
    }),
  );
  expect(known.totals.configured_slot_hours).toBe(16);
  expect(known.capacity.annotations).toHaveLength(2);
  const unknown = build(base({ window, capacity: [{ at: DAY0 + HOUR, slots: 10 }] }));
  expect(unknown.totals.unknown_capacity_hours).toBe(1);
  expect(unknown.totals.configured_slot_hours).toBe(10);
  expect(build(base({ window })).capacity.source).toBe("unknown");
});

test("usage is reported per dimension and an unpriced role makes cash spend inconclusive", async () => {
  const build = await load();
  const at = DAY0 + HOUR;
  const turn = (session_id: string, model: string): FleetTurn => ({
    session_id,
    runtime: "claude",
    model,
    at,
    input: 10,
    cache_read: 5,
    cache_write: 1,
    output: 4,
  });
  const report = build(
    base({
      sessions: [sess("e", { card_id: "A" }), sess("t", { role: "tl" })],
      cardClasses: new Map([["A", "feature"]]),
      turns: [turn("e", "priced"), turn("t", "unpriced")],
      events: [
        ev(at, "pmv.verdict", { card: "A", verdict: "PASS" }),
        ev(at, "session.owner-prompt", { session: "e" }),
      ],
    }),
  );
  const day = report.days[0];
  const eng = day?.usage.role.find((r) => r.key === "engineer");
  expect(eng?.input_tokens).toBe(10);
  expect(eng?.cache_tokens).toBe(6);
  expect(eng?.usd).toBe(0);
  expect(eng?.verified_issues).toBe(1);
  expect(eng?.owner_interventions_per_verified_issue).toBe(1);
  expect(day?.usage.issue_class.find((r) => r.key === "feature")?.verified_issues).toBe(1);
  expect(day?.price_coverage).toEqual({
    inconclusive: true,
    no_price: [expect.objectContaining({ role: "tl", provider: "anthropic", tokens: 20 })],
    no_usage: [],
  });
});

test("stage waits report median, p90, sample size and the age of unfinished issues", async () => {
  const build = await load();
  const card = (n: string, wait: number, work: number, after: number) => {
    const eligible = DAY0 + HOUR;
    const start = eligible + wait * MIN;
    return {
      session: sess(`s-${n}`, { card_id: n, started_at: start }),
      events: [
        ev(eligible, "card.moved", { card: n, state: "ready" }),
        ev(start + work * MIN, "review.verdict", { card: n, verdict: "PASS" }),
        ev(start + work * MIN, "session.exit", { session: `s-${n}` }),
        ev(start + (work + after) * MIN, "pmv.verdict", { card: n, verdict: "PASS" }),
      ],
    };
  };
  const a = card("A", 10, 30, 5);
  const b = card("B", 20, 60, 15);
  const report = build(
    base({
      sessions: [a.session, b.session],
      events: [
        ...a.events,
        ...b.events,
        ev(DAY0 + 2 * HOUR, "card.moved", { card: "U", state: "ready" }),
      ],
    }),
  );
  const w = report.stage_waits;
  expect(w.sample_size).toBe(2);
  expect(w.waiting_to_start_s.median).toBe(15 * 60);
  expect(w.working_s.median).toBe(45 * 60);
  expect(w.waiting_after_review_s.median).toBe(10 * 60);
  expect(w.total_s.p90).toBe((20 + 60 + 15) * 60);
  expect(w.unfinished_eligible).toEqual({
    count: 1,
    median_age_s: 22 * 3600,
    max_age_s: 22 * 3600,
  });
});

test("the report makes no provider call", async () => {
  const fetchStub = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("provider client called"),
  );
  try {
    const build = await load();
    build(base({ capacity: [{ at: DAY0, slots: 2 }] }));
    expect(fetchStub).toHaveBeenCalledTimes(0);
  } finally {
    fetchStub.mockRestore();
  }
});

test("withdrawn or unauthorized work is not preventable", async () => {
  const build = await load();
  const t0 = DAY0 + HOUR;
  const window = { start: t0, end: t0 + 10 * MIN };
  const run = (events: FleetEvent[]) =>
    build(
      base({
        window,
        capacity: [{ at: DAY0, slots: 3, machine: "hq" }],
        cardRepos: new Map([["X", "r"]]),
        machineRepos: new Map([["hq", new Set(["r"])]]),
        events,
      }),
    ).totals;
  const ready = ev(t0 - MIN, "card.moved", { card: "X", state: "ready" });
  const spec = ev(t0 - MIN, "spec.review", { card: "X", verdict: "PASS" });
  expect(run([ready]).preventable_slot_minutes).toBe(0);
  expect(run([ready]).empty_slot_minutes.unknown).toBe(30);
  expect(run([ready, spec]).preventable_slot_minutes).toBe(10);
  const withdrawn = ev(t0 - 1, "card.moved", { card: "X", state: "backlog" });
  expect(run([ready, spec, withdrawn]).preventable_slot_minutes).toBe(0);
});

test("working time leaves out the recorded idle spans of a live session", async () => {
  const build = await load();
  const start = DAY0 + HOUR;
  const report = build(
    base({
      sessions: [sess("s", { card_id: "A", started_at: start })],
      events: [
        ev(start - MIN, "card.moved", { card: "A", state: "ready" }),
        ev(start + 10 * MIN, "session.idle", { session: "s" }),
        ev(start + 40 * MIN, "session.active", { session: "s" }),
        ev(start + 60 * MIN, "pmv.verdict", { card: "A", verdict: "PASS" }),
      ],
    }),
  );
  expect(report.stage_waits.working_s.median).toBe(30 * 60);
});

test("a live session with no counted turn makes cash spend inconclusive and names its role", async () => {
  const build = await load();
  const report = build(base({ sessions: [sess("quiet", { role: "tl" })] }));
  expect(report.days[0]?.price_coverage).toEqual({
    inconclusive: true,
    no_price: [],
    no_usage: [{ role: "tl", provider: "anthropic" }],
  });
});

test("a free slot on a machine without the repository does not make work preventable", async () => {
  const build = await load();
  const t0 = DAY0 + HOUR;
  const totals = build(
    base({
      window: { start: t0, end: t0 + 10 * MIN },
      capacity: [
        { at: DAY0, slots: 2, machine: "w1" },
        { at: DAY0, slots: 1, machine: "w2" },
      ],
      cardRepos: new Map([
        ["X", "a"],
        ["Y", "a"],
      ]),
      machineRepos: new Map([
        ["w1", new Set(["b"])],
        ["w2", new Set(["a"])],
      ]),
      events: ["X", "Y"].flatMap((card) => [
        ev(t0 - MIN, "card.moved", { card, state: "ready" }),
        ev(t0 - MIN, "spec.review", { card, verdict: "PASS" }),
      ]),
    }),
  ).totals;
  expect(totals.preventable_slot_minutes).toBe(10);
});

test("a session with only synthetic turns has no counted usage", async () => {
  const build = await load();
  const report = build(
    base({
      sessions: [sess("s", { role: "tl" })],
      turns: [
        {
          session_id: "s",
          runtime: "claude",
          model: "<synthetic>",
          at: DAY0 + HOUR,
          input: 1,
          cache_read: 0,
          cache_write: 0,
          output: 1,
        },
      ],
    }),
  );
  expect(report.days[0]?.price_coverage.no_usage).toEqual([{ role: "tl", provider: "anthropic" }]);
});

test("a fleet-wide record and machine records are not summed together", async () => {
  const build = await load();
  const window = { start: DAY0, end: DAY0 + 3 * HOUR };
  const report = build(
    base({
      window,
      capacity: [
        { at: DAY0, slots: 4 },
        { at: DAY0 + HOUR, slots: 3, machine: "a" },
        { at: DAY0 + HOUR, slots: 3, machine: "b" },
        { at: DAY0 + 2 * HOUR, slots: 5 },
      ],
    }),
  );
  expect(report.totals.configured_slot_hours).toBe(4 + 6 + 5);
});
