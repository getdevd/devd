import { expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { Pricer } from "../../../src/metrics/cost.ts";
import type {
  FleetEvent,
  FleetInput,
  FleetSession,
  FleetTurn,
} from "../../../src/metrics/fleet.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY_MS = 24 * HOUR;
const D1 = Date.UTC(2026, 11, 1);
const D3 = Date.UTC(2026, 11, 3);
const D5 = Date.UTC(2026, 11, 5);

const ev = (at: number, kind: string, data: Record<string, unknown>): FleetEvent => ({
  at,
  kind,
  data,
});
const pricer: Pricer = {
  price: (t) =>
    t.model === "priced" ? { input: 1, cache_write: 1, cache_read: 1, output: 1 } : null,
  provider: () => "anthropic",
};
const lead: FleetSession = {
  session_id: "lead",
  role: "tl",
  card_id: null,
  project: "p",
  machine: "hq",
  runtime: "claude",
  status: "running",
  started_at: D1,
};
/** `output` million output tokens of a model at `at`. */
const turn = (at: number, output: number, model = "priced"): FleetTurn => ({
  session_id: "lead",
  runtime: "claude",
  model,
  at,
  input: 0,
  cache_read: 0,
  cache_write: 0,
  output: output * 1_000_000,
});
/** A card that is ready at `ready` and verified `hours` later. */
const card = (id: string, ready: number, hours: number): FleetEvent[] => [
  ev(ready, "card.moved", { card: id, state: "ready" }),
  ev(ready + hours * HOUR, "pmv.verdict", { card: id, verdict: "PASS" }),
];
/** One card that waits one hour for a free slot of a machine that holds its repository. */
const idleCard: FleetEvent[] = [
  ev(D1, "card.moved", { card: "P", state: "ready" }),
  ev(D1, "spec.review", { card: "P", verdict: "PASS" }),
  ev(D1 + HOUR, "card.moved", { card: "P", state: "in_progress" }),
];

const input = (start: number, end: number, over: Partial<FleetInput>): FleetInput => ({
  window: { start, end },
  events: [],
  sessions: [lead],
  cardClasses: new Map(),
  cardRepos: new Map([["P", "r"]]),
  machineRepos: new Map([["hq", new Set(["r"])]]),
  turns: [],
  pricer,
  capacity: [{ machine: "hq", at: D1, slots: 1 }],
  version: "t",
  ...over,
});

const load = async () => {
  const fleet = await import("../../../src/metrics/fleet.ts").catch(() => null);
  expect(fleet?.compareFleet).toBeDefined();
  if (fleet === null) throw new Error("fleet module missing");
  return fleet;
};

const BEFORE = [1, 2, 3, 4, 5].flatMap((h) => card(`b${h}`, D1 + 10 * HOUR, h));
const AFTER = [1, 1, 2, 2, 3, 3].flatMap((h, i) => card(`a${i}`, D3 + 10 * HOUR, h));

async function compare(over: { after?: Partial<FleetInput>; limit?: number } = {}) {
  const { buildFleet, compareFleet } = await load();
  const events = [...idleCard, ...BEFORE, ...AFTER, ...(over.after?.events ?? [])];
  const before = buildFleet(
    input(D1, D3, { events, turns: [turn(D1 + HOUR, 1), turn(D1 + DAY_MS + HOUR, 1)] }),
  );
  const after = buildFleet(
    input(D3, D5, {
      events,
      turns: [turn(D3 + HOUR, 0.5), turn(D3 + DAY_MS + HOUR, 0.5)],
      ...over.after,
    }),
  );
  return compareFleet(before, after, over.limit);
}

test("two seeded windows give the six figures with sample sizes and an improvement", async () => {
  const c = await compare();
  expect(c.before).toMatchObject({
    verified_issues: 5,
    verified_issues_per_day: 2.5,
    completion_sample_size: 5,
    median_completion_s: 3 * 3600,
    p90_completion_s: 5 * 3600,
    unfinished_issues: 1,
    median_unfinished_age_s: 2 * 86400,
    preventable_slot_minutes: 60,
    average_daily_usd: 1,
    window_days: 2,
    inconclusive_reasons: [],
  });
  expect(c.after).toMatchObject({
    verified_issues: 6,
    verified_issues_per_day: 3,
    completion_sample_size: 6,
    median_completion_s: 2 * 3600,
    p90_completion_s: 3 * 3600,
    unfinished_issues: 1,
    median_unfinished_age_s: 4 * 86400,
    preventable_slot_minutes: 0,
    average_daily_usd: 0.5,
    inconclusive_reasons: [],
  });
  expect(c.verdict).toBe("improved");
});

test("spend above the authorized daily limit is not an improvement", async () => {
  expect((await compare({ limit: 0.4 })).verdict).toBe("not improved");
});

test("a window with fewer than 5 verified issues is inconclusive", async () => {
  const { buildFleet, compareFleet } = await load();
  const events = [...idleCard, ...BEFORE, ...AFTER.slice(0, 8)];
  const c = compareFleet(
    buildFleet(input(D1, D3, { events, turns: [turn(D1 + HOUR, 1), turn(D1 + DAY_MS + HOUR, 1)] })),
    buildFleet(input(D3, D5, { events, turns: [turn(D3 + HOUR, 1), turn(D3 + DAY_MS + HOUR, 1)] })),
  );
  expect(c.before.inconclusive_reasons).toEqual([]);
  expect(c.after.verified_issues).toBe(4);
  expect(c.after.inconclusive_reasons).toEqual(["fewer than 5 verified issues"]);
  expect(c.verdict).toBe("inconclusive");
});

test("spend that rounds to the limit but exceeds it is not an improvement", async () => {
  const c = await compare({
    after: { turns: [turn(D3 + HOUR, 0.504), turn(D3 + DAY_MS + HOUR, 0.504)] },
    limit: 0.5,
  });
  expect(c.after.average_daily_usd).toBe(0.5);
  expect(c.verdict).toBe("not improved");
});

test("incomplete pricing is inconclusive though spend is numeric", async () => {
  const c = await compare({
    after: {
      turns: [turn(D3 + HOUR, 0.5), turn(D3 + DAY_MS + HOUR, 0.5), turn(D3 + 2 * HOUR, 1, "none")],
    },
  });
  expect(c.after.average_daily_usd).toBe(0.5);
  expect(c.after.inconclusive_reasons).toContain("incomplete pricing");
  expect(c.verdict).toBe("inconclusive");
});

test("an issue verified at a from instant counts there and one at a to instant in the next", async () => {
  const { buildFleet } = await load();
  const events = [
    ev(D1 - HOUR, "card.moved", { card: "x", state: "ready" }),
    ev(D1, "pmv.verdict", { card: "x", verdict: "PASS" }),
    ev(D3 - HOUR, "card.moved", { card: "y", state: "ready" }),
    ev(D3, "pmv.verdict", { card: "y", verdict: "PASS" }),
  ];
  const before = buildFleet(input(D1, D3, { events }));
  const after = buildFleet(input(D3, D5, { events }));
  expect(before.totals.distinct_verified_issues).toBe(1);
  expect(after.totals.distinct_verified_issues).toBe(1);
  expect(before.stage_waits.sample_size).toBe(1);
  expect(after.stage_waits.sample_size).toBe(1);
  // y is unfinished at the end of the window that excludes it
  expect(before.stage_waits.unfinished_eligible.count).toBe(1);
});

// ---- the command ----

const A = "2026-12-01T00:00Z..2026-12-03T00:00Z";
const B = "2026-12-03T00:00Z..2026-12-05T00:00Z";

function seeded(): string {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const clock = new FakeClock(D1);
  const store = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error("store did not open");
  for (const e of [...BEFORE, ...AFTER].sort((a, b) => a.at - b.at)) {
    clock.advance(e.at - clock.now());
    const data = Object.fromEntries(Object.entries(e.data).map(([k, v]) => [k, String(v)]));
    store.value.appendEvent(e.kind, data);
  }
  store.value.close();
  return home;
}

async function run(home: string, args: string[]) {
  let out = "";
  let err = "";
  const nope = () => {
    throw new Error("not used");
  };
  const deps: CliDeps = {
    clock: new FakeClock(D5),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: nope,
    reviewer: nope,
    verifyResults: nope,
    runner: nope,
    git: nope,
    codeHost: nope,
    readStdin: async () => "",
  };
  const code = await main(["metrics", "fleet", ...args], deps);
  return { code, out, err };
}

test("the comparison repeats byte for byte and makes no network call", async () => {
  const fetchStub = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network used"));
  try {
    const home = seeded();
    const first = await run(home, ["--compare", A, B, "--json"]);
    const second = await run(home, ["--compare", A, B, "--json"]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(second.out).toBe(first.out);
    const body = JSON.parse(first.out);
    expect(body.before.verified_issues).toBe(5);
    expect(body.after.verified_issues).toBe(6);
    expect(fetchStub).toHaveBeenCalledTimes(0);
  } finally {
    fetchStub.mockRestore();
  }
});

test("a bad window or a missing second window exits non-zero", async () => {
  for (const args of [
    ["--compare", A],
    ["--compare", A, "2026-12-03"],
    ["--compare", `${B}..x`, A],
  ]) {
    const r = await run(tempDir(), args);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--compare");
  }
});
